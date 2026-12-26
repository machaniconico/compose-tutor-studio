import { describe, expect, it } from 'vitest';
import {
  automationTargetsForTrack, automationTargetKey,
  automationTargetTypesForTrack,
  createEmptyProject,
  effectiveMasterTrackId,
  isSupportedAutomationTarget,
  type AutomationTarget,
} from '../src/index';

const clock = () => new Date('2026-07-30T00:00:00.000Z');

describe('automation target support', () => {
  it('uses the first Master as the only volume-capable Master', () => {
    const project = createEmptyProject({ clock });
    const effectiveMaster = project.tracks.find((track) => track.type === 'master')!;
    const regularTrack = project.tracks.find((track) => track.type === 'instrument')!;
    const compatibilityMaster = {
      ...structuredClone(effectiveMaster),
      id: 'target-compatibility-master',
    };
    project.tracks.push(compatibilityMaster);

    expect(effectiveMasterTrackId(project)).toBe(effectiveMaster.id);
    expect(automationTargetTypesForTrack(project, regularTrack.id)).toEqual([
      'track-volume',
      'track-pan',
      'track-filter-cutoff',
    ]);
    expect(automationTargetTypesForTrack(project, effectiveMaster.id)).toEqual([
      'track-volume',
    ]);
    expect(automationTargetTypesForTrack(project, compatibilityMaster.id)).toEqual([]);
    expect(automationTargetTypesForTrack(project, 'missing')).toEqual([]);
    expect(isSupportedAutomationTarget(project, {
      type: 'track-volume',
      trackId: effectiveMaster.id,
    })).toBe(true);
    expect(isSupportedAutomationTarget(project, {
      type: 'track-pan',
      trackId: effectiveMaster.id,
    })).toBe(false);
    expect(isSupportedAutomationTarget(
      project,
      { type: 'track-gain', trackId: regularTrack.id } as unknown as AutomationTarget,
    )).toBe(false);
  });

  it('returns null when a compatibility project has no Master', () => {
    const project = createEmptyProject({ clock });
    project.tracks = project.tracks.filter((track) => track.type !== 'master');

    expect(effectiveMasterTrackId(project)).toBeNull();
  });
});

it('enumerates distinct sends then same-type insert instances in project order', () => {
  const p = createEmptyProject({ clock });
  const track = p.tracks.find(t => t.type === 'instrument')!;
  for (const id of ['b', 'a']) {
    p.audioRouting.sends.push({ id, sourceTrackId: track.id, targetBusId: 'bus' + id, enabled: false, gain: 0, position: 'pre-fader' });
    track.effects.push({ id, type: 'filter', enabled: false, params: {} });
  }
  const targets = automationTargetsForTrack(p, track.id);
  expect(targets.slice(3).map(t => automationTargetKey(t).split('\0').slice(2))).toEqual([
    ['b'], ['a'], ['b', 'cutoff'], ['b', 'resonance'], ['a', 'cutoff'], ['a', 'resonance'],
  ]);
  expect(automationTargetsForTrack(p, effectiveMasterTrackId(p)!).map(t => t.type)).toEqual(['track-volume', 'master-pan', 'tempo']);
});

import { automationParameterGroup } from '../src/index';

it('distinguishes voice cutoff from insert filters and excludes tempo', () => {
  const trackId = 't';
  const targets: AutomationTarget[] = [
    { trackId, type: 'track-volume' }, { trackId, type: 'track-pan' }, { trackId, type: 'master-pan' },
    { trackId, type: 'track-filter-cutoff' }, { trackId, type: 'track-insert-param', effectId: 'f', param: 'cutoff' },
    { trackId, type: 'track-send-level', sendId: 's' }, { trackId, type: 'tempo' },
  ];
  expect(targets.map(automationParameterGroup)).toEqual(['volume', 'pan', 'pan', 'filter', 'insert', 'send', undefined]);
});
