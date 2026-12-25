export type AudioAssetActivityKind = 'audio-lease' | 'asset-store' | 'export';

const activities = new Map<symbol, AudioAssetActivityKind>();
let epoch = 0;

export function beginAudioAssetActivity(kind: AudioAssetActivityKind): () => void {
  const token = Symbol();
  activities.set(token, kind);
  epoch++;
  return () => { activities.delete(token); };
}

export function activeAudioAssetActivities(): readonly AudioAssetActivityKind[] {
  return [...activities.values()];
}

export function audioAssetActivityEpoch(): number {
  return epoch;
}

export function __resetAudioAssetActivityForTest(): void {
  activities.clear();
  epoch = 0;
}
