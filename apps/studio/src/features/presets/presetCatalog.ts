import { CHANNEL_PRESETS, type ChannelPresetId } from '../../audio/channelPresets';
import { STUDIO_SYNTH_PRESETS } from '../tracklist/trackPresentation';

export const PRESET_CATEGORY_LABELS = {
  keys: '鍵盤',
  pad: 'パッド',
  bass: 'ベース',
  lead: 'リード',
  'strings-brass': '弦・管楽器',
  fx: '音づくり FX',
} as const;

export type PresetCategory = keyof typeof PRESET_CATEGORY_LABELS;

type PresetDetails = Readonly<{ label: string; description: string }>;

export type PresetCatalogEntry = PresetDetails & (
  | Readonly<{ kind: 'synth'; id: string; category: Exclude<PresetCategory, 'fx'> }>
  | Readonly<{ kind: 'fx'; id: ChannelPresetId; category: 'fx' }>
);

const synthCategories: Readonly<Partial<Record<string, Exclude<PresetCategory, 'fx'>>>> = {
  softPad: 'pad',
  brightPluck: 'lead',
  warmBass: 'bass',
  brightLead: 'lead',
  'p22:pianoLike': 'keys',
  'p22:bell': 'keys',
  'p22:organLike': 'keys',
  'p22:stringsLike': 'strings-brass',
  'p22:brassLike': 'strings-brass',
  'p22:pluck': 'strings-brass',
  'p22:deepSubBass': 'bass',
  'p22:softKeys': 'keys',
  'p22:squareLead': 'lead',
  'p22:glassPad': 'pad',
};

export const PRESET_CATALOG: readonly PresetCatalogEntry[] = [
  ...STUDIO_SYNTH_PRESETS.map(({ name, label, description }): PresetCatalogEntry => ({
    kind: 'synth', id: name, label, description, category: synthCategories[name] ?? 'keys',
  })),
  ...CHANNEL_PRESETS.map(({ id, label, description }): PresetCatalogEntry => ({
    kind: 'fx', id, label, description, category: 'fx',
  })),
];

export function filterPresetCatalog(
  entries: readonly PresetCatalogEntry[],
  { query = '', category, kind }: Readonly<{
    query?: string;
    category?: PresetCategory;
    kind?: PresetCatalogEntry['kind'];
  }>,
): PresetCatalogEntry[] {
  const keyword = query.normalize('NFKC').trim().toLowerCase();
  return entries.filter((entry) =>
    (category === undefined || entry.category === category)
      && (kind === undefined || entry.kind === kind)
      && [entry.label, entry.description, entry.id].some((field) => field.normalize('NFKC').toLowerCase().includes(keyword)),
  );
}
