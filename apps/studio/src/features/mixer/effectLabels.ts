import type { InsertAutomationParam, EffectType as InsertEffectType } from '@cts/project-model';
export const MASTER_PAN = 'マスター出力の左右バランス';
type EffectInfo = {
  label: string;
  addLabel: string;
  summary: string;
};

type ParamControl = {
  key: InsertAutomationParam;
  label: string;
  low: string;
  high: string;
};

export const EFFECT_INFO: Record<InsertEffectType, EffectInfo> = {
  filter: {
    label: 'フィルター',
    addLabel: 'フィルターを追加',
    summary: '高い音をやわらかくします',
  },
  delay: {
    label: 'ディレイ',
    addLabel: 'やまびこを追加',
    summary: '音を少し遅らせて重ねます',
  },
  reverb: {
    label: 'リバーブ',
    addLabel: '響きを追加',
    summary: '部屋の残響のように広げます',
  },
  eq: {
    label: 'イコライザー',
    addLabel: 'イコライザーを追加',
    summary: '低音・中音・高音の明るさを調整します',
  },
  compressor: {
    label: 'コンプ',
    addLabel: 'コンプを追加',
    summary: '大きすぎる音をおさえて音量を揃えます',
  },
};

export const PARAM_CONTROLS: Record<InsertEffectType, ParamControl[]> = {
  filter: [
    { key: 'cutoff', label: '明るさ', low: '丸い', high: '明るい' },
    { key: 'resonance', label: 'くせ', low: '自然', high: '強い' },
  ],
  delay: [
    { key: 'delayTime', label: '遅れ', low: '短い', high: '長い' },
    { key: 'feedback', label: 'くり返し', low: '少ない', high: '多い' },
    { key: 'mix', label: '混ぜる量', low: 'うすい', high: '濃い' },
  ],
  reverb: [
    { key: 'wet', label: '響き', low: '近い', high: '広い' },
    { key: 'decay', label: '余韻', low: '短い', high: '長い' },
  ],
  eq: [
    { key: 'lowGain', label: '低音', low: 'へらす', high: 'ふやす' },
    { key: 'midGain', label: '中音', low: 'へらす', high: 'ふやす' },
    { key: 'highGain', label: '高音', low: 'やわらかい', high: '明るい' },
  ],
  compressor: [
    { key: 'threshold', label: 'かかり始め', low: '小さい音から', high: '大きい音だけ' },
    { key: 'ratio', label: 'そろえる強さ', low: '自然', high: '強い' },
    { key: 'attack', label: '反応', low: '速い', high: 'ゆっくり' },
    { key: 'release', label: '戻り', low: '短い', high: '長い' },
  ],
};

