import type { EffectConfig } from '@cts/project-model';
import {
  normalizeEffectConfig,
  type InsertEffectType,
} from './effects';

export type ChannelPresetId =
  | 'vocal-front'
  | 'warm-piano'
  | 'tight-bass'
  | 'bright-lead'
  | 'lofi-vintage'
  | 'punchy-drums'
  | 'flat-reset';

export type ChannelPresetEffectTemplate = Readonly<{
  type: InsertEffectType;
  params: Readonly<Record<string, number>>;
}>;

export type ChannelPreset = Readonly<{
  id: ChannelPresetId;
  label: string;
  description: string;
  effects: readonly ChannelPresetEffectTemplate[];
}>;

/**
 * 初心者向けの1クリック「音づくりプリセット」。
 * 既存の正規化済み EffectConfig（0..1 パラメータ）だけを使うため、
 * プロジェクトのスキーマ変更なしで保存・Undo・ライブ再生・WAV書き出しにそのまま対応する。
 */
export const CHANNEL_PRESETS: readonly ChannelPreset[] = [
  {
    id: 'vocal-front',
    label: 'ボーカルを前に',
    description: '低いもたつきを抑え、声の輪郭をくっきりさせて軽い響きを足します。',
    effects: [
      { type: 'eq', params: { lowGain: 0.36, midGain: 0.58, highGain: 0.62 } },
      { type: 'compressor', params: { threshold: 0.48, ratio: 0.38, attack: 0.14, release: 0.32 } },
      { type: 'reverb', params: { wet: 0.18, decay: 0.38 } },
    ],
  },
  {
    id: 'warm-piano',
    label: '温かい鍵盤',
    description: '高域の角を少し丸め、自然な広がりと奥行きを足します。',
    effects: [
      { type: 'eq', params: { lowGain: 0.54, midGain: 0.52, highGain: 0.44 } },
      { type: 'reverb', params: { wet: 0.24, decay: 0.5 } },
    ],
  },
  {
    id: 'tight-bass',
    label: 'タイトなベース',
    description: '低音をしっかり支えつつ、音量のばらつきを整えます。',
    effects: [
      { type: 'eq', params: { lowGain: 0.64, midGain: 0.44, highGain: 0.38 } },
      { type: 'compressor', params: { threshold: 0.44, ratio: 0.45, attack: 0.1, release: 0.28 } },
    ],
  },
  {
    id: 'bright-lead',
    label: 'くっきりリード',
    description: 'メロディが前に抜けるように高域を上げ、軽いやまびこを加えます。',
    effects: [
      { type: 'eq', params: { lowGain: 0.4, midGain: 0.56, highGain: 0.66 } },
      { type: 'delay', params: { delayTime: 0.3, feedback: 0.22, mix: 0.2 } },
    ],
  },
  {
    id: 'lofi-vintage',
    label: 'Lo-Fi風',
    description: '高域を丸く削り、懐かしく落ち着いた質感にします。',
    effects: [
      { type: 'filter', params: { cutoff: 0.46, resonance: 0.2 } },
      { type: 'eq', params: { lowGain: 0.56, midGain: 0.58, highGain: 0.26 } },
      { type: 'reverb', params: { wet: 0.22, decay: 0.42 } },
    ],
  },
  {
    id: 'punchy-drums',
    label: 'すっきりドラム',
    description: 'キックとスネアの輪郭を整え、リズムをはっきり前に出します。',
    effects: [
      { type: 'eq', params: { lowGain: 0.58, midGain: 0.45, highGain: 0.6 } },
      { type: 'compressor', params: { threshold: 0.5, ratio: 0.4, attack: 0.16, release: 0.24 } },
    ],
  },
  {
    id: 'flat-reset',
    label: '効果をリセット',
    description: 'このトラックの効果をすべて外し、元の音に戻します。',
    effects: [],
  },
];

const PRESET_BY_ID = new Map<string, ChannelPreset>(
  CHANNEL_PRESETS.map((preset) => [preset.id, preset]),
);

export function isChannelPresetId(value: string): value is ChannelPresetId {
  return PRESET_BY_ID.has(value);
}

export function getChannelPreset(presetId: ChannelPresetId): ChannelPreset {
  const preset = PRESET_BY_ID.get(presetId);
  if (!preset) {
    throw new Error(`Unknown channel preset: ${presetId}`);
  }
  return preset;
}

/** Build normalized EffectConfig instances for a preset using the caller's ID generator. */
export function buildChannelPresetEffects(
  presetId: ChannelPresetId,
  createId: () => string,
): EffectConfig[] {
  const preset = getChannelPreset(presetId);
  return preset.effects.map((template) =>
    normalizeEffectConfig({
      id: createId(),
      type: template.type,
      enabled: true,
      params: { ...template.params },
    }),
  );
}

/** Return the matching preset ID if the track's current effects exactly match a preset. */
export function findMatchingChannelPresetId(
  effects: readonly EffectConfig[],
): ChannelPresetId | null {
  if (effects.length === 0) return 'flat-reset';
  const normalized = effects.map(normalizeEffectConfig);
  for (const preset of CHANNEL_PRESETS) {
    if (preset.effects.length !== normalized.length) continue;
    const matches = preset.effects.every((template, index) => {
      const actual = normalized[index];
      if (!actual || !actual.enabled || actual.type !== template.type) return false;
      const expected = normalizeEffectConfig({
        id: actual.id,
        type: template.type,
        enabled: true,
        params: { ...template.params },
      });
      const expectedKeys = Object.keys(expected.params);
      if (Object.keys(actual.params).length !== expectedKeys.length) return false;
      return expectedKeys.every(
        (key) => Math.abs((actual.params[key] ?? 0) - (expected.params[key] ?? 0)) <= 1e-4,
      );
    });
    if (matches) return preset.id;
  }
  return null;
}
