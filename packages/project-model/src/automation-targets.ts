import type { AutomationTarget, Track, EffectType, Project, TrackAutomationTarget } from './types';

type AutomationTargetProject = Readonly<{ tracks: readonly Track[] }> & Partial<Pick<Project, 'audioRouting' | 'schemaVersion'>>;

const TRACK_AUTOMATION_TARGET_TYPES = Object.freeze([
  'track-volume',
  'track-pan',
] as const);
const INSTRUMENT_AUTOMATION_TARGET_TYPES = Object.freeze([
  ...TRACK_AUTOMATION_TARGET_TYPES,
  'track-filter-cutoff',
] as const);
const MASTER_AUTOMATION_TARGET_TYPES = Object.freeze([
  'track-volume',
] as const);
// Pinned literal: Math.log2(10) is not guaranteed identical across platforms; Rust uses std::f64::consts::LOG2_10.
export const MAX_FILTER_CUTOFF_OCTAVES = 3.321928094887362;

export const INSERT_AUTOMATION_PARAMS = {
  filter: ['cutoff', 'resonance'],
  delay: ['delayTime', 'feedback', 'mix'],
  reverb: ['wet', 'decay'],
  eq: ['lowGain', 'midGain', 'highGain'],
  compressor: ['threshold', 'ratio', 'attack', 'release'],
} as const satisfies Record<EffectType, readonly string[]>;
export type InsertAutomationParam = (typeof INSERT_AUTOMATION_PARAMS)[EffectType][number];

export function automationTargetExtraKeys(kind: unknown): readonly string[] {
  if (kind === 'track-send-level') return ['sendId'];
  if (kind === 'track-insert-param') return ['effectId', 'param'];
  return [];
}

export function automationTargetKey(target: AutomationTarget): string {
  const parts = [target.type, target.trackId];
  if (target.type === 'track-send-level') parts.push(target.sendId);
  if (target.type === 'track-insert-param') parts.push(target.effectId, target.param);
  return parts.join('\u0000');
}

export function isPlaybackTarget(target: AutomationTarget): target is TrackAutomationTarget {
  return target.type === 'track-volume' || target.type === 'track-pan' || target.type === 'track-filter-cutoff';
}

const AUTOMATION_VALUE_RANGES = {
  'track-send-level': [0, 2],
  'track-insert-param': [0, 1],
  'master-pan': [-1, 1],
  tempo: [20, 300],
  'track-volume': [0, 2],
  'track-pan': [-1, 1],
  'track-filter-cutoff': [-MAX_FILTER_CUTOFF_OCTAVES, MAX_FILTER_CUTOFF_OCTAVES],
} as const satisfies Record<AutomationTarget['type'], readonly [number, number]>;

export function isAutomationTargetType(value: unknown): value is AutomationTarget['type'] {
  return typeof value === 'string' && Object.hasOwn(AUTOMATION_VALUE_RANGES, value);
}

export function automationValueRange(
  type: AutomationTarget['type'],
): readonly [number, number] {
  return AUTOMATION_VALUE_RANGES[type];
}

const NO_AUTOMATION_TARGET_TYPES = Object.freeze(
  [] as TrackAutomationTarget['type'][],
);

/** The first Master in canonical project order is the effective output sink. */
export function effectiveMasterTrackId(project: AutomationTargetProject): string | null {
  return project.tracks.find((track) => track.type === 'master')?.id ?? null;
}

/**
 * Playback automation targets for one Track.
 * Compatibility Masters after the effective Master intentionally expose none.
 */
export function automationTargetTypesForTrack(
  project: AutomationTargetProject,
  trackId: string,
): readonly TrackAutomationTarget['type'][] {
  const track = project.tracks.find((candidate) => candidate.id === trackId);
  if (track === undefined) return NO_AUTOMATION_TARGET_TYPES;
  if (track.type === 'instrument') return INSTRUMENT_AUTOMATION_TARGET_TYPES;
  if (track.type !== 'master') return TRACK_AUTOMATION_TARGET_TYPES;
  return track.id === effectiveMasterTrackId(project)
    ? MASTER_AUTOMATION_TARGET_TYPES
    : NO_AUTOMATION_TARGET_TYPES;
}

/** Runtime-safe target support check used at every project-model boundary. */
export function isSupportedAutomationTarget(
  project: AutomationTargetProject,
  target: AutomationTarget,
): boolean {
  if (
    typeof target !== 'object'
    || target === null
    || !Object.hasOwn(target, 'trackId')
    || !Object.hasOwn(target, 'type')
    || typeof target.trackId !== 'string'
    || !isAutomationTargetType(target.type)
  ) {
    return false;
  }
  return unsupportedTargetField(project, target) === null;
}

export function unsupportedTargetField(project: AutomationTargetProject, target: AutomationTarget): string | null {
  const { trackId } = target;
  if (!isPlaybackTarget(target) && project.schemaVersion !== undefined && project.schemaVersion < 14) {
    return 'type';
  }
  const extra = automationTargetExtraKeys(target.type);
  const unexpected = Object.keys(target).find(key => key !== 'trackId' && key !== 'type' && !extra.includes(key));
  if (unexpected !== undefined) return unexpected;
  for (const key of extra) if (!Object.hasOwn(target, key)) return key;
  const types = automationTargetTypesForTrack(project, trackId);
  if (!types.length) return 'trackId';
  switch (target.type) {
    case 'tempo':
    case 'master-pan':
      return trackId === effectiveMasterTrackId(project) ? null : 'trackId';
    case 'track-send-level': {
      const send = project.audioRouting?.sends.find(item => item.id === target.sendId);
      if (!send) return 'sendId';
      return send.sourceTrackId === trackId ? null : 'trackId';
    }
    case 'track-insert-param': {
      const effect = project.tracks.find(track => track.id === trackId)?.effects.find(item => item.id === target.effectId);
      if (!effect) return 'effectId';
      return INSERT_AUTOMATION_PARAMS[effect.type]?.some(param => param === target.param) ? null : 'param';
    }
    default: return types.includes(target.type) ? null : 'trackId';
  }
}

/** Editor choices in channel, routing and rack order. Recording stays on the basic targets. */
export function automationTargetsForTrack(project: Project, trackId: string): readonly AutomationTarget[] {
  const choices = new Map<string, AutomationTarget>();
  function add(target: AutomationTarget) {
    if (isSupportedAutomationTarget(project, target)) choices.set(automationTargetKey(target), target);
  }
  for (const type of automationTargetTypesForTrack(project, trackId)) add({ type, trackId });
  add({ type: 'master-pan', trackId });
  add({ type: 'tempo', trackId });
  for (const send of project.audioRouting.sends) {
    if (send.sourceTrackId === trackId) add({ type: 'track-send-level', trackId, sendId: send.id });
  }
  for (const effect of project.tracks.find(t => t.id === trackId)?.effects ?? []) {
    for (const param of INSERT_AUTOMATION_PARAMS[effect.type]) {
      add({ type: 'track-insert-param', trackId, effectId: effect.id, param });
    }
  }
  return [...choices.values()];
}

export const AUTOMATION_PARAMETER_GROUPS = Object.freeze(['volume', 'pan', 'filter', 'send', 'insert'] as const);
export type AutomationParameterGroup = typeof AUTOMATION_PARAMETER_GROUPS[number];

export function automationParameterGroup(target: AutomationTarget): AutomationParameterGroup | undefined {
  switch (target.type) {
    case 'track-volume': return 'volume';
    case 'track-pan':
    case 'master-pan': return 'pan';
    case 'track-filter-cutoff': return 'filter';
    case 'track-send-level': return 'send';
    case 'track-insert-param': return 'insert';
    case 'tempo': return undefined;
  }
}
